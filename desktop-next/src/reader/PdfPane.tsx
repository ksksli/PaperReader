import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { configureWorker, documentSource, pdfjsLib, pdfjsViewer } from "./pdfjs";
import { buildHeuristicOutline } from "./outlineFallback";
import type { Anchor, ReadingState, ReaderZoomMode } from "../shell/types";

/** Final-state value of PDF.js `FindState.NOT_FOUND` (0=FOUND, 1=NOT_FOUND, 2=WRAPPED, 3=PENDING). */
export const FIND_NOT_FOUND = (pdfjsViewer?.FindState?.NOT_FOUND ?? 1) as number;

export type OutlineSource = "bookmarks" | "heuristic" | "none";
export type OutlineItem = { title: string; dest: unknown; depth: number; page?: number };
export type FindResult = { state: number; current: number; total: number };

/** Settled view state; mirrors the shell `ReaderPageInfo` (0-based page). */
export type PaneViewState = {
  page: number;
  pageCount: number;
  scale: number;
  zoomMode: ReaderZoomMode;
  anchor?: Anchor;
};

export type ViewChangeReason = "user" | "programmatic" | "restore";

export type PaneHandle = {
  getPage(): number;
  getPageCount(): number;
  setPage(page: number, silent?: boolean): void;
  fitWidth(): void;
  zoomBy(factor: number): void;
  getScale(): number;
  getZoomMode(): ReaderZoomMode;
  getContainer(): HTMLDivElement | null;
  find(query: string, again: boolean, previous: boolean, done?: (result: FindResult) => void): void;
  clearFind(): void;
  getMatches(): { current: number; total: number };
  getOutline(): OutlineItem[];
  goToDest(dest: unknown): void;
  /** Page-relative PDF point + normalised viewport anchor (new-style reading state). */
  getReadingState(): PaneViewState;
  /** Apply `reading.get` state; safe before or after the document finished loading. */
  applyReadingState(state: ReadingState): void;
  /** Programmatic zoom used by toolbar and sync-zoom. */
  applyZoom(mode: ReaderZoomMode, scale: number): void;
  isReady(): boolean;
  preserveScaleOnNextResize(): void;
};

type SelectionPayload = {
  text: string;
  rect: { x: number; y: number; width: number; height: number };
  side: "left" | "right";
};

type Props = {
  /** Process-lifetime handle used to address the bytes through pdfdoc://. */
  token: string;
  /** Diagnostics only; position persistence happens host-side via reading.save. */
  docId?: string;
  name?: string;
  side: "left" | "right";
  onPageChanged?: (page: number, pageCount: number) => void;
  onReady?: (pages: number) => void;
  onSelection?: (payload: SelectionPayload | null) => void;
  onFindMatches?: (matches: { current: number; total: number }) => void;
  onStatus?: (text: string) => void;
  onOutline?: (items: OutlineItem[], source: OutlineSource) => void;
  onViewState?: (state: PaneViewState, reason: ViewChangeReason) => void;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function flattenOutline(items: any[], depth: number): OutlineItem[] {
  const out: OutlineItem[] = [];
  for (const item of items) {
    if (!item || typeof item.title !== "string") continue;
    out.push({ title: item.title, dest: item.dest, depth });
    if (Array.isArray(item.items) && item.items.length) {
      out.push(...flattenOutline(item.items, depth + 1));
    }
  }
  return out;
}

function pageElementAt(target: EventTarget | null, clientX: number, clientY: number): HTMLElement | null {
  if (target instanceof Element) {
    const direct = target.closest(".page[data-page-number]");
    if (direct instanceof HTMLElement) return direct;
  }
  const hit = document.elementFromPoint(clientX, clientY);
  if (hit instanceof Element) {
    const found = hit.closest(".page[data-page-number]");
    if (found instanceof HTMLElement) return found;
  }
  return null;
}

/** Page element nearest to a viewport point (covers the gap between pages). */
function nearestPageElement(container: HTMLElement, clientX: number, clientY: number): HTMLElement | null {
  const direct = pageElementAt(null, clientX, clientY);
  if (direct) return direct;
  let best: HTMLElement | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  container.querySelectorAll<HTMLElement>(".page[data-page-number]").forEach((element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0) return;
    const distance = clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = element;
    }
  });
  return best;
}

export const PdfPane = forwardRef<PaneHandle, Props>(function PdfPane(props, ref) {
  const { token, name, side, docId } = props;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<HTMLDivElement | null>(null);
  const viewerObj = useRef<any>(null);
  const loadingTask = useRef<any>(null);
  const outlineRef = useRef<OutlineItem[]>([]);
  const docRef = useRef<any>(null);
  const linkRef = useRef<any>(null);
  /** Monotonic generation: async results from an older document must never win. */
  const generationRef = useRef(0);
  /** One-shot echo token for programmatic page jumps (sync), never a time window. */
  const expectedPageRef = useRef<number | null>(null);
  const findDoneRef = useRef<((result: FindResult) => void) | null>(null);
  const matchesRef = useRef({ current: 0, total: 0 });
  const selectionReported = useRef(false);
  const readyRef = useRef(false);
  const pagesInitRef = useRef(false);
  const pagesLoadedRef = useRef(false);
  const anchorEpoch = useRef(0);
  const pendingRestoreRef = useRef<ReadingState | null>(null);
  const zoomModeRef = useRef<ReaderZoomMode>("width");
  const viewReasonRef = useRef<ViewChangeReason>("user");
  const pageReasonRef = useRef<ViewChangeReason>("user");
  const emitTimer = useRef<number | null>(null);
  const lastEmitSignature = useRef("");

  // Helpers defined inside the viewer effect, exposed here for the imperative API.
  const captureRef = useRef<() => Anchor | null>(() => null);
  const applyAnchorRef = useRef<(anchor: Anchor) => boolean>(() => false);
  const applyZoomRef = useRef<(mode: ReaderZoomMode, scale: number) => void>(() => {});
  const emitRef = useRef<(reason: ViewChangeReason) => void>(() => {});
  const applyRestoreRef = useRef<((state: ReadingState, then: () => void) => void) | null>(null);

  const cb = useRef(props);
  const preserveScaleOnResize = useRef(false);
  useEffect(() => {
    cb.current = props;
  });

  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const generation = ++generationRef.current;
    const container = containerRef.current;
    const viewerEl = viewerRef.current;
    if (!container || !viewerEl) return;
    configureWorker();
    const live = () => generation === generationRef.current;

    // Per-document reset: never merge the previous document's state.
    readyRef.current = false;
    pagesInitRef.current = false;
    pagesLoadedRef.current = false;
    expectedPageRef.current = null;
    findDoneRef.current = null;
    matchesRef.current = { current: 0, total: 0 };
    outlineRef.current = [];
    selectionReported.current = false;
    anchorEpoch.current += 1;
    pendingRestoreRef.current = null;
    zoomModeRef.current = "width";
    viewReasonRef.current = "user";
    pageReasonRef.current = "user";
    lastEmitSignature.current = "";
    if (emitTimer.current !== null) {
      window.clearTimeout(emitTimer.current);
      emitTimer.current = null;
    }
    setError(null);
    cb.current.onReady?.(0);
    cb.current.onOutline?.([], "none");
    cb.current.onSelection?.(null);

    const eventBus = new pdfjsViewer.EventBus();
    const abort = new AbortController();
    const linkService = new pdfjsViewer.PDFLinkService({ eventBus });
    const findController = new pdfjsViewer.PDFFindController({ linkService, eventBus, updateMatchesCountOnProgress: true });
    const viewer = new pdfjsViewer.PDFViewer({
      container,
      viewer: viewerEl,
      eventBus,
      linkService,
      findController,
      maxCanvasPixels: 2 ** 24,
      abortSignal: abort.signal,
    });
    linkService.setViewer(viewer);
    linkRef.current = linkService;
    viewerObj.current = viewer;

    const setMatchState = (currentCount: number, total: number) => {
      matchesRef.current = { current: currentCount, total };
      cb.current.onFindMatches?.(matchesRef.current);
    };

    // ---------------------------------------------------------- anchor helpers
    const captureAnchor = (): Anchor | null => {
      const v = viewerObj.current;
      if (!v || !v.pagesCount) return null;
      const cRect = container.getBoundingClientRect();
      const clientX = cRect.left + container.clientWidth / 2;
      const clientY = cRect.top + container.clientHeight / 2;
      const element = nearestPageElement(container, clientX, clientY);
      if (!element) return null;
      const pageNumber = Number(element.dataset.pageNumber);
      if (!Number.isFinite(pageNumber) || pageNumber < 1) return null;
      const pdfPage = v.getPageView(pageNumber - 1)?.pdfPage;
      if (!pdfPage) return null;
      let base: any;
      try {
        base = pdfPage.getViewport({ scale: 1 });
      } catch {
        return null;
      }
      const rect = element.getBoundingClientRect();
      if (!base || base.width <= 0 || base.height <= 0 || rect.width <= 0) return null;
      const pxPerPoint = rect.width / base.width;
      if (!Number.isFinite(pxPerPoint) || pxPerPoint <= 0) return null;
      const x = clamp((clientX - rect.left) / pxPerPoint, 0, base.width);
      const y = clamp((clientY - rect.top) / pxPerPoint, 0, base.height);
      const viewX = clamp((clientX - cRect.left) / Math.max(1, container.clientWidth), 0, 1);
      const viewY = clamp((clientY - cRect.top) / Math.max(1, container.clientHeight), 0, 1);
      if (![x, y, viewX, viewY].every((value) => Number.isFinite(value))) return null;
      return { page: pageNumber - 1, x, y, viewX, viewY };
    };

    const applyAnchor = (anchor: Anchor): boolean => {
      const v = viewerObj.current;
      if (!v) return false;
      const element = container.querySelector<HTMLElement>(`.page[data-page-number="${anchor.page + 1}"]`);
      if (!element) return false;
      const pdfPage = v.getPageView(anchor.page)?.pdfPage;
      if (!pdfPage) return false;
      let base: any;
      try {
        base = pdfPage.getViewport({ scale: 1 });
      } catch {
        return false;
      }
      const rect = element.getBoundingClientRect();
      const cRect = container.getBoundingClientRect();
      if (!base || base.width <= 0 || rect.width <= 0) return false;
      const pxPerPoint = rect.width / base.width;
      const wantX = cRect.left + anchor.viewX * container.clientWidth;
      const wantY = cRect.top + anchor.viewY * container.clientHeight;
      const dx = rect.left + anchor.x * pxPerPoint - wantX;
      const dy = rect.top + anchor.y * pxPerPoint - wantY;
      if (Math.abs(dx) > 0.5) container.scrollLeft += dx;
      if (Math.abs(dy) > 0.5) container.scrollTop += dy;
      return true;
    };

    // ---------------------------------------------------------- view-state plumbing
    const getViewState = (): PaneViewState => {
      let anchor: Anchor | undefined;
      if (readyRef.current) {
        try {
          anchor = captureAnchor() ?? undefined;
        } catch {
          anchor = undefined;
        }
      }
      return {
        page: Math.max(0, (viewer.currentPageNumber || 1) - 1),
        pageCount: viewer.pagesCount || 0,
        scale: viewer.currentScale || 1,
        zoomMode: zoomModeRef.current,
        ...(anchor ? { anchor } : {}),
      };
    };

    const emitView = (reason: ViewChangeReason) => {
      if (!live() || !readyRef.current) return;
      const state = getViewState();
      const signature = `${state.page}|${state.pageCount}|${state.scale.toFixed(4)}|${state.zoomMode}|${
        state.anchor
          ? `${state.anchor.page}:${state.anchor.x.toFixed(2)}:${state.anchor.y.toFixed(2)}:${state.anchor.viewX.toFixed(3)}:${state.anchor.viewY.toFixed(3)}`
          : ""
      }`;
      if (reason !== "restore" && signature === lastEmitSignature.current) return;
      lastEmitSignature.current = signature;
      cb.current.onViewState?.(state, reason);
    };

    const scheduleEmit = (reason: ViewChangeReason) => {
      viewReasonRef.current = reason;
      if (emitTimer.current !== null) window.clearTimeout(emitTimer.current);
      emitTimer.current = window.setTimeout(() => {
        emitTimer.current = null;
        emitView(viewReasonRef.current);
      }, 160);
    };

    // ---------------------------------------------------------- scale / page application
    const applyZoomInternal = (mode: ReaderZoomMode, scale: number) => {
      if (mode === "width" || mode === "page") {
        zoomModeRef.current = "width";
        viewer.currentScaleValue = "page-width";
      } else {
        zoomModeRef.current = "custom";
        const fallback = viewer.currentScale || 1;
        viewer.currentScale = clamp(Number.isFinite(scale) && scale > 0 ? scale : fallback, 0.15, 6);
      }
    };

    const applyVisualState = (state: ReadingState) => {
      if (!viewer.pdfDocument || !pagesInitRef.current) return;
      const mode: ReaderZoomMode = state.zoomMode === "page" ? "width" : state.zoomMode;
      applyZoomInternal(mode, state.scale);
      const page = clamp(Math.round(state.page) + 1, 1, viewer.pagesCount || 1);
      if (page !== viewer.currentPageNumber) viewer.currentPageNumber = page;
    };

    /** Apply state incl. anchor; `then` runs once the layout is ready for it. */
    const applyRestore = (state: ReadingState, then: () => void) => {
      const v = viewerObj.current;
      if (!v || !v.pdfDocument || !pagesInitRef.current) {
        then();
        return;
      }
      applyVisualState(state);
      if (!state.anchor) {
        then();
        return;
      }
      let attempts = 0;
      const step = () => {
        if (!live()) return;
        if (applyAnchor(state.anchor!)) {
          then();
          return;
        }
        if (attempts++ > 60) {
          then();
          return;
        }
        window.requestAnimationFrame(step);
      };
      window.requestAnimationFrame(step);
    };

    let restoringInitialView = false;
    const finishInitialRestore = () => {
      if (!live() || readyRef.current || restoringInitialView) return;
      restoringInitialView = true;
      const state = pendingRestoreRef.current;
      const finalize = () => {
        if (!live()) return;
        readyRef.current = true;
        cb.current.onReady?.(viewer.pagesCount || 0);
        emitView("restore");
      };
      if (state) applyRestore(state, finalize);
      else finalize();
    };

    // ---------------------------------------------------------- selection plumbing
    const dismissSelection = () => {
      if (!selectionReported.current) return;
      selectionReported.current = false;
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        /* ignore */
      }
      cb.current.onSelection?.(null);
    };

    const reportSelection = (payload: SelectionPayload | null) => {
      selectionReported.current = !!payload;
      cb.current.onSelection?.(payload);
    };

    // ---------------------------------------------------------- viewer events
    eventBus.on("pagesinit", () => {
      if (!live()) return;
      pagesInitRef.current = true;
      if (pendingRestoreRef.current) applyVisualState(pendingRestoreRef.current);
      else viewer.currentScaleValue = "page-width";
      // The docked inspector/sidebar can settle layout after pagesinit. Kick
      // the official rendering queue once the container has its final bounds.
      requestAnimationFrame(() => { if (live()) viewer.update(); });
    });

    eventBus.on("pagesloaded", () => {
      if (!live()) return;
      pagesLoadedRef.current = true;
      pagesInitRef.current = true;
      if (readyRef.current) return;
      if (pendingRestoreRef.current) {
        // Ensure scale/page are set even if pagesinit ordering differed.
        applyVisualState(pendingRestoreRef.current);
      }
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (!live()) return;
          finishInitialRestore();
        });
      });
    });

    // Reading can start after the first real paint. `pagesloaded` waits for
    // every page's metadata and is not the right readiness barrier for a viewer.
    eventBus.on("pagerendered", (event: any) => {
      if (!live() || event.cssTransform || event.isDetailView) return;
      if (event.error) {
        cb.current.onStatus?.(`PDF 绘制失败：${event.error.message ?? event.error}`);
        return;
      }
      requestAnimationFrame(() => finishInitialRestore());
    });

    eventBus.on("pagechanging", (event: any) => {
      if (!live()) return;
      const expected = expectedPageRef.current;
      const reason = pageReasonRef.current;
      expectedPageRef.current = null;
      pageReasonRef.current = "user";
      if (!readyRef.current) return;
      if (expected === event.pageNumber) {
        scheduleEmit("programmatic");
        return;
      }
      cb.current.onPageChanged?.(event.pageNumber, viewer.pagesCount || 0);
      scheduleEmit(reason);
    });

    eventBus.on("scalechanging", (event: any) => {
      if (!live()) return;
      // Layout refits (sidebar/inspector/divider/resize-observer) dispatch
      // scalechanging too; they must not tear down an open selection bubble.
      if (readyRef.current) scheduleEmit(viewReasonRef.current);
    });

    eventBus.on("updatefindmatchescount", (event: any) => {
      if (!live()) return;
      setMatchState(event.matchesCount?.current ?? 0, event.matchesCount?.total ?? 0);
    });

    eventBus.on("updatefindcontrolstate", (event: any) => {
      if (!live()) return;
      if (event.matchesCount) setMatchState(event.matchesCount.current ?? 0, event.matchesCount.total ?? 0);
      if (event.state === pdfjsViewer.FindState.NOT_FOUND) setMatchState(0, 0);
      if (event.state !== pdfjsViewer.FindState.PENDING) {
        const done = findDoneRef.current;
        findDoneRef.current = null;
        done?.({ state: event.state, current: matchesRef.current.current, total: matchesRef.current.total });
      }
    });

    // ---------------------------------------------------------- document loading
    const load = async () => {
      try {
        loadingTask.current = pdfjsLib.getDocument(documentSource(token));
        const doc = await loadingTask.current.promise;
        if (!live()) {
          await doc.destroy?.();
          return;
        }
        linkService.setDocument(doc, null);
        viewer.setDocument(doc);
        docRef.current = doc;
        let outline: OutlineItem[] = [];
        try {
          outline = flattenOutline((await doc.getOutline()) ?? [], 0);
        } catch {
          outline = [];
        }
        if (!live()) return;
        outlineRef.current = outline;
        if (outline.length > 0) {
          cb.current.onOutline?.(outline, "bookmarks");
        } else {
          cb.current.onOutline?.([], "none");
          void buildHeuristicOutline(doc, live).then((items) => {
            if (!live() || !items.length) return;
            const entries: OutlineItem[] = items.map((item) => ({
              title: item.title,
              dest: null,
              depth: item.depth,
              page: item.page,
            }));
            outlineRef.current = entries;
            cb.current.onOutline?.(entries, "heuristic");
          });
        }
      } catch (err: any) {
        if (!live()) return;
        const message = err?.message ?? String(err);
        setError(message);
        cb.current.onStatus?.(`无法打开 PDF：${message}`);
      }
    };
    void load();

    // Layout changes do not emit a window resize (sidebar, inspector, divider).
    // Batch them so dragging a divider does not rerender PDF pages each pixel.
    let resizeTimer: number | undefined;
    let previousWidth = container.clientWidth;
    const resizeObserver = new ResizeObserver(() => {
      const nextWidth = container.clientWidth;
      const widthChanged = Math.abs(nextWidth - previousWidth) > 1;
      previousWidth = nextWidth;
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (!live() || !viewer.pdfDocument || !container.clientHeight) return;
        if (widthChanged && !preserveScaleOnResize.current && zoomModeRef.current === "width") {
          // pdf.js re-applies the previous scroll target while refitting; keep the
          // reader's current page instead of snapping back to the stale location.
          const pageBefore = viewer.currentPageNumber;
          viewer.currentScaleValue = "page-width";
          if (viewer.currentPageNumber !== pageBefore) viewer.currentPageNumber = pageBefore;
        }
        preserveScaleOnResize.current = false;
        viewer.update();
      }, 120);
    });
    resizeObserver.observe(container);

    // ---------------------------------------------------------- input: ctrl+wheel zoom
    const onWheel = (event: WheelEvent) => {
      expectedPageRef.current = null;
      dismissSelection();
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const v = viewerObj.current;
      if (!v || !v.pdfDocument) return;
      const epochAtStart = ++anchorEpoch.current;
      const oldScale = v.currentScale as number;
      const factor = Math.pow(1.1, -Math.sign(event.deltaY));
      const next = clamp(oldScale * factor, 0.15, 6);
      if (Math.abs(next - oldScale) < 0.001) return;
      zoomModeRef.current = "custom";
      viewReasonRef.current = "user";
      const clientX = event.clientX;
      const clientY = event.clientY;
      const pageEl = pageElementAt(event.target, clientX, clientY);
      let anchor: { el: HTMLElement; rx: number; ry: number } | null = null;
      if (pageEl) {
        const rect = pageEl.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          anchor = { el: pageEl, rx: (clientX - rect.left) / rect.width, ry: (clientY - rect.top) / rect.height };
        }
      }
      v.currentScale = next;
      if (!anchor) {
        scheduleEmit("user");
        return;
      }
      const captured = anchor;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (!live() || epochAtStart !== anchorEpoch.current) return;
          const rect = captured.el.getBoundingClientRect();
          const targetX = rect.left + captured.rx * rect.width;
          const targetY = rect.top + captured.ry * rect.height;
          const dx = targetX - clientX;
          const dy = targetY - clientY;
          if (Math.abs(dx) > 0.5) container.scrollLeft += dx;
          if (Math.abs(dy) > 0.5) container.scrollTop += dy;
          scheduleEmit("user");
        });
      });
    };
    container.addEventListener("wheel", onWheel, { passive: false });

    const onMouseUp = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        reportSelection(null);
        return;
      }
      const range = selection.getRangeAt(0);
      if (!container.contains(range.commonAncestorContainer)) {
        reportSelection(null);
        return;
      }
      const text = selection.toString().replace(/\s+$/g, "");
      if (!text.trim()) {
        reportSelection(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      reportSelection({ text, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, side });
    };
    container.addEventListener("mouseup", onMouseUp);

    const onInputStart = () => {
      expectedPageRef.current = null;
    };
    container.addEventListener("pointerdown", onInputStart, true);
    container.addEventListener("touchstart", onInputStart, { passive: true });

    const onScroll = () => {
      if (!readyRef.current) return;
      scheduleEmit("user");
      if (selectionReported.current) dismissSelection();
    };
    container.addEventListener("scroll", onScroll, { passive: true });

    // Expose helpers for the imperative API (bound to this document generation).
    captureRef.current = captureAnchor;
    applyAnchorRef.current = applyAnchor;
    applyZoomRef.current = (mode, scale) => applyZoomInternal(mode, scale);
    emitRef.current = emitView;
    applyRestoreRef.current = applyRestore;

    return () => {
      resizeObserver.disconnect();
      window.clearTimeout(resizeTimer);
      if (generationRef.current === generation) generationRef.current = generation + 1;
      anchorEpoch.current += 1;
      if (emitTimer.current !== null) {
        window.clearTimeout(emitTimer.current);
        emitTimer.current = null;
      }
      container.removeEventListener("wheel", onWheel);
      container.removeEventListener("mouseup", onMouseUp);
      container.removeEventListener("pointerdown", onInputStart, true);
      container.removeEventListener("touchstart", onInputStart);
      container.removeEventListener("scroll", onScroll);
      if (viewerObj.current === viewer) viewerObj.current = null;
      docRef.current = null;
      linkRef.current = null;
      outlineRef.current = [];
      expectedPageRef.current = null;
      findDoneRef.current = null;
      readyRef.current = false;
      pagesInitRef.current = false;
      pagesLoadedRef.current = false;
      pendingRestoreRef.current = null;
      captureRef.current = () => null;
      applyAnchorRef.current = () => false;
      applyZoomRef.current = () => {};
      emitRef.current = () => {};
      applyRestoreRef.current = null;
      if (selectionReported.current) {
        selectionReported.current = false;
        cb.current.onSelection?.(null);
      }
      cb.current.onReady?.(0);
      cb.current.onOutline?.([], "none");
      const task = loadingTask.current;
      loadingTask.current = null;
      try {
        viewer.setDocument(null);
      } catch {
        /* ignore */
      }
      void task?.destroy?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const setPage = useCallback((page: number, silent = false) => {
    const v = viewerObj.current;
    if (!v) return;
    const target = clamp(Math.round(page), 1, v.pagesCount || 1);
    pageReasonRef.current = silent ? "programmatic" : "user";
    if (silent) {
      expectedPageRef.current = v.currentPageNumber === target ? null : target;
    } else {
      expectedPageRef.current = null;
    }
    const container = silent ? containerRef.current : null;
    const keepScrollLeft = container ? container.scrollLeft : null;
    v.currentPageNumber = target;
    if (container && keepScrollLeft !== null) {
      // PDF.js scrolls to the target page's top-left when the current page
      // changes. A synchronized page change (silent) must not copy the source
      // pane's horizontal offset onto this pane, so restore this pane's own
      // horizontal position after the jump.
      if (container.scrollLeft !== keepScrollLeft) container.scrollLeft = keepScrollLeft;
      requestAnimationFrame(() => {
        if (container.scrollLeft !== keepScrollLeft) container.scrollLeft = keepScrollLeft;
      });
    }
  }, []);

  const applyReadingState = useCallback((state: ReadingState) => {
    pendingRestoreRef.current = state;
    const v = viewerObj.current;
    if (!v || !v.pdfDocument) return;
    applyRestoreRef.current?.(state, () => {
      if (readyRef.current) emitRef.current("restore");
    });
  }, []);

  useImperativeHandle(
    ref,
    (): PaneHandle => ({
      getPage: () => viewerObj.current?.currentPageNumber ?? 1,
      getPageCount: () => viewerObj.current?.pagesCount ?? 0,
      setPage,
      fitWidth: () => {
        anchorEpoch.current += 1;
        viewReasonRef.current = "programmatic";
        const v = viewerObj.current;
        if (!v) return;
        v.currentScaleValue = "page-width";
        emitRef.current("programmatic");
      },
      zoomBy: (factor: number) => {
        anchorEpoch.current += 1;
        viewReasonRef.current = "programmatic";
        zoomModeRef.current = "custom";
        const v = viewerObj.current;
        if (!v) return;
        v.currentScale = clamp(v.currentScale * factor, 0.15, 6);
        emitRef.current("programmatic");
      },
      getScale: () => viewerObj.current?.currentScale ?? 1,
      getZoomMode: () => zoomModeRef.current,
      getContainer: () => containerRef.current,
      find: (query: string, again: boolean, previous: boolean, done?: (result: FindResult) => void) => {
        const v = viewerObj.current;
        if (!v || !v.pdfDocument) {
          done?.({ state: FIND_NOT_FOUND, current: 0, total: 0 });
          return;
        }
        findDoneRef.current = done ?? null;
        v.eventBus.dispatch("find", {
          source: globalThis,
          type: again ? "again" : "",
          query,
          caseSensitive: false,
          entireWord: false,
          highlightAll: true,
          findPrevious: previous,
          matchDiacritics: false,
        });
      },
      clearFind: () => {
        const v = viewerObj.current;
        findDoneRef.current = null;
        if (!v) return;
        v.eventBus.dispatch("find", {
          source: globalThis,
          type: "",
          query: "",
          caseSensitive: false,
          entireWord: false,
          highlightAll: false,
          findPrevious: false,
          matchDiacritics: false,
        });
        matchesRef.current = { current: 0, total: 0 };
        cb.current.onFindMatches?.(matchesRef.current);
      },
      getMatches: () => matchesRef.current,
      getOutline: () => outlineRef.current,
      goToDest: (dest: unknown) => {
        pageReasonRef.current = "user";
        if (dest && linkRef.current) linkRef.current.goToDestination(dest);
      },
      getReadingState: (): PaneViewState => {
        let anchor: Anchor | undefined;
        try {
          anchor = captureRef.current() ?? undefined;
        } catch {
          anchor = undefined;
        }
        const v = viewerObj.current;
        return {
          page: Math.max(0, (v?.currentPageNumber ?? 1) - 1),
          pageCount: v?.pagesCount ?? 0,
          scale: v?.currentScale ?? 1,
          zoomMode: zoomModeRef.current,
          ...(anchor ? { anchor } : {}),
        };
      },
      applyReadingState,
      applyZoom: (mode: ReaderZoomMode, scale: number) => {
        anchorEpoch.current += 1;
        viewReasonRef.current = "programmatic";
        applyZoomRef.current(mode, scale);
        emitRef.current("programmatic");
      },
      isReady: () => readyRef.current,
      preserveScaleOnNextResize: () => { preserveScaleOnResize.current = true; },
    }),
    [setPage, applyReadingState],
  );

  return (
    <section className="pane" data-side={side} data-doc-id={docId || undefined}>
      <header className="pane__head">
        <span className="pane__title" title={name}>
          {side === "left" ? "原文" : "译文"}
        </span>
      </header>
      {error ? <div className="pane__error">无法打开：{error}</div> : null}
      <div className="viewerWrap">
        <div className="viewerContainer" ref={containerRef}>
          <div className="pdfViewer" ref={viewerRef} />
        </div>
      </div>
    </section>
  );
});
