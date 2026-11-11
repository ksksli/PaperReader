import { useCallback, useEffect, useRef, useState } from "react";
import { ReaderView } from "../reader/ReaderView";
import type {
  DocView,
  PendingTask,
  ReaderPageInfo,
  ReaderSide,
  Settings,
  SortOrder,
  TaskShellEvent,
  TaskState,
  ToastMessage,
  TranslateRequest,
  TranslationStatus,
} from "./types";
import {
  bridgeAvailable,
  businessCall,
  cancelTask,
  docExportTranslation,
  docHandle,
  docReveal,
  dropHookAvailable,
  droppedFilePaths,
  errorText,
  pickDirectory,
  pickPdfPaths,
  subscribeDroppedPaths,
  subscribeTasks,
  supportsDirectoryPicker,
  taskSnapshot,
  validateDroppedPaths,
} from "./bridge";
import { clampSidebarWidth, SIDEBAR_DEFAULT } from "./format";
import { Sidebar, type SidebarTask } from "./Sidebar";
import { ImportTarget } from "./ImportTarget";
import { TaskBar } from "./TaskBar";
import { SettingsDialog } from "./SettingsDialog";
import { TranslateDialog, type TranslateAvailability } from "./TranslateDialog";
import { RemoveDialog } from "./RemoveDialog";
import { Menu, ToastViewport, type MenuItem } from "./ui";

const WIDTH_KEY = "paperreader.shell.sidebarWidth";
const NARROW_BREAKPOINT = 1040;
const ACTIVE_TASK_STATES: TaskState[] = ["hashing", "running", "cancelling"];

type BootState = "loading" | "ready" | "error";

function readStoredWidth(): number {
  try {
    const raw = localStorage.getItem(WIDTH_KEY);
    if (raw) return clampSidebarWidth(Number(raw));
  } catch {
    /* storage unavailable */
  }
  return SIDEBAR_DEFAULT;
}

function isActiveTask(task: TranslationStatus | undefined | null): task is TranslationStatus {
  return Boolean(task && ACTIVE_TASK_STATES.includes(task.state as TaskState));
}

/**
 * Formal application shell for stage 3+4.
 *
 * Owns the library/history, import, settings, translation task attribution and
 * the reader↔document token handoff. The reader itself is `ReaderView`
 * (`src/reader/**`, implemented by the reader owner against the frozen props in
 * `src/shell/types.ts`).
 */
export function ShellApp() {
  const [bootState, setBootState] = useState<BootState>("loading");
  const [bootMessage, setBootMessage] = useState("");
  const [bootKey, setBootKey] = useState(0);
  const [readOnly, setReadOnly] = useState<{ value: boolean; reason: string } | null>(null);

  const [documents, setDocuments] = useState<DocView[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<SortOrder>("date");
  const [settings, setSettings] = useState<Settings | null>(null);
  const [hasKey, setHasKey] = useState(false);

  const [sidebarWidth, setSidebarWidth] = useState(readStoredWidth);
  const [collapsed, setCollapsed] = useState(false);
  const toggleSidebar = useCallback(() => setCollapsed(value => !value), []);
  const [narrow, setNarrow] = useState(() => window.innerWidth < NARROW_BREAKPOINT);

  const [handles, setHandles] = useState<{
    docId: string;
    originalToken: string;
    translationToken: string | null;
  } | null>(null);
  const [openingDocumentId, setOpeningDocumentId] = useState<string | null>(null);
  const [activeSide, setActiveSide] = useState<ReaderSide>("left");
  const [pageInfo, setPageInfo] = useState<Record<ReaderSide, ReaderPageInfo | null>>({
    left: null,
    right: null,
  });
  const [taskByDoc, setTaskByDoc] = useState<Record<string, TranslationStatus>>({});

  const [importBusy, setImportBusy] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const dragDepth = useRef(0);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [translateDoc, setTranslateDoc] = useState<DocView | null>(null);
  const [translateAvailability, setTranslateAvailability] = useState<TranslateAvailability | null>(null);
  const [removeDoc, setRemoveDoc] = useState<DocView | null>(null);
  const [rowMenu, setRowMenu] = useState<{ doc: DocView; x: number; y: number } | null>(null);

  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const toastSeq = useRef(0);

  const documentsRef = useRef<DocView[]>(documents);
  const activeIdRef = useRef<string | null>(activeId);
  const handlesRef = useRef(handles);
  const settingsRef = useRef<Settings | null>(settings);
  const readOnlyRef = useRef(false);
  const taskByDocRef = useRef<Record<string, TranslationStatus>>(taskByDoc);
  const refreshing = useRef(false);

  useEffect(() => {
    documentsRef.current = documents;
  }, [documents]);
  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);
  useEffect(() => {
    handlesRef.current = handles;
  }, [handles]);
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);
  useEffect(() => {
    readOnlyRef.current = readOnly?.value ?? false;
  }, [readOnly]);
  useEffect(() => {
    taskByDocRef.current = taskByDoc;
  }, [taskByDoc]);

  const pushToast = useCallback((tone: ToastMessage["tone"], text: string) => {
    const id = (toastSeq.current += 1);
    setToasts((current) => [...current, { id, tone, text }].slice(-4));
    window.setTimeout(() => {
      setToasts((current) => current.filter((toast) => toast.id !== id));
    }, 5200);
  }, []);

  // ---------------------------------------------------------------- documents
  const refreshLibrary = useCallback(async (): Promise<DocView[] | null> => {
    if (refreshing.current) return null;
    refreshing.current = true;
    try {
      const list = await businessCall("library.list", {});
      documentsRef.current = list.documents;
      setDocuments(list.documents);
      return list.documents;
    } catch (error) {
      pushToast("error", errorText(error));
      return null;
    } finally {
      refreshing.current = false;
    }
  }, [pushToast]);

  const syncHandlesFor = useCallback(
    async (doc: DocView): Promise<void> => {
      try {
        const original = await docHandle(doc.id, "original");
        let translationToken: string | null = null;
        if (doc.translationExists) {
          try {
            translationToken = (await docHandle(doc.id, "translation")).token;
          } catch {
            translationToken = null;
          }
        }
        const value = { docId: doc.id, originalToken: original.token, translationToken };
        handlesRef.current = value;
        setHandles(value);
      } catch (error) {
        pushToast("error", errorText(error));
      }
    },
    [pushToast],
  );

  const openDocument = useCallback(
    async (docId: string, options?: { silent?: boolean }): Promise<void> => {
      setOpeningDocumentId(docId);
      try {
        const opened = await businessCall("library.open", { id: docId });
        const nextDocuments = documentsRef.current.map((doc) => (doc.id === docId ? opened.document : doc));
        documentsRef.current = nextDocuments;
        setDocuments(nextDocuments);
        activeIdRef.current = docId;
        setActiveId(docId);
        setActiveSide("left");

        const original = await docHandle(docId, "original");
        let translationToken: string | null = null;
        if (opened.document.translationExists) {
          try {
            translationToken = (await docHandle(docId, "translation")).token;
          } catch (error) {
            if (!options?.silent) pushToast("error", `译文文件无法读取：${errorText(error)}`);
          }
        }
        const value = { docId, originalToken: original.token, translationToken };
        handlesRef.current = value;
        setHandles(value);
      } catch (error) {
        // Opening failed (record gone, file moved, handle error): return to the
        // empty workspace instead of leaving a stale "opening" placeholder.
        activeIdRef.current = null;
        setActiveId(null);
        handlesRef.current = null;
        setHandles(null);
        if (!options?.silent) pushToast("error", errorText(error));
      } finally {
        setOpeningDocumentId(null);
      }
    },
    [pushToast],
  );
  const openDocumentRef = useRef(openDocument);
  useEffect(() => {
    openDocumentRef.current = openDocument;
  }, [openDocument]);

  const refreshLibraryRef = useRef(refreshLibrary);
  useEffect(() => {
    refreshLibraryRef.current = refreshLibrary;
  }, [refreshLibrary]);
  const syncHandlesRef = useRef(syncHandlesFor);
  useEffect(() => {
    syncHandlesRef.current = syncHandlesFor;
  }, [syncHandlesFor]);

  // -------------------------------------------------------------------- boot
  useEffect(() => {
    let cancelled = false;
    if (!bridgeAvailable()) {
      setBootState("error");
      setBootMessage(
        "本机业务服务未连接：没有检测到 window.paperReader.business。请从 Paper Reader 客户端主程序启动，而不是用浏览器直接打开页面。",
      );
      return undefined;
    }
    setBootState("loading");
    void (async () => {
      try {
        const hello = await businessCall("host.hello", {});
        const settingsSnapshot = await businessCall("settings.get", {});
        const list = await businessCall("library.list", {});
        if (cancelled) return;
        setReadOnly({ value: hello.readOnly, reason: hello.readOnlyReason });
        readOnlyRef.current = hello.readOnly;
        settingsRef.current = settingsSnapshot.settings;
        setSettings(settingsSnapshot.settings);
        setHasKey(settingsSnapshot.hasKey);
        setSort(settingsSnapshot.settings.sortOrder === "name" ? "name" : "date");
        documentsRef.current = list.documents;
        setDocuments(list.documents);

        try {
          const storedWidth = localStorage.getItem(WIDTH_KEY);
          if (storedWidth !== null) setSidebarWidth(clampSidebarWidth(Number(storedWidth)));
          else if (typeof list.ui?.sidebarWidth === "number") setSidebarWidth(clampSidebarWidth(list.ui.sidebarWidth));
        } catch {
          /* storage unavailable */
        }

        setBootState("ready");
        const snapshot = await taskSnapshot();
        if (!cancelled && snapshot && snapshot.documentId) {
          setTaskByDoc((current) => ({ ...current, [snapshot.documentId as string]: snapshot }));
        }
        const bootActive = list.activeId && list.documents.some((doc) => doc.id === list.activeId) ? list.activeId : null;
        if (!cancelled && bootActive) void openDocumentRef.current(bootActive, { silent: true });
      } catch (error) {
        if (!cancelled) {
          setBootState("error");
          setBootMessage(errorText(error));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bootKey]);

  // ------------------------------------------------------------------- tasks
  /**
   * Refresh the library and re-issue handles after a task completes.
   * The host may associate the mono PDF slightly after the event (or keep it in
   * the internal directory when publishing failed), so retry a few times before
   * giving up; readers must never keep the pre-task token.
   */
  const refreshAfterTask = async (documentId: string, attempt = 0): Promise<void> => {
    const list = await refreshLibraryRef.current();
    if (list) {
      const active = list.find((doc) => doc.id === activeIdRef.current);
      if (active) await syncHandlesRef.current(active);
      const target = list.find((doc) => doc.documentId === documentId);
      if (target?.translationExists) return;
    }
    if (attempt < 3) {
      await new Promise((resolve) => window.setTimeout(resolve, 350));
      await refreshAfterTask(documentId, attempt + 1);
    }
  };
  const refreshAfterTaskRef = useRef(refreshAfterTask);
  refreshAfterTaskRef.current = refreshAfterTask;

  const handleTaskEvent = useCallback(
    (event: TaskShellEvent) => {
      if (event.event === "library.changed") {
        if (typeof event.documentId === "string" && event.documentId) {
          void refreshAfterTaskRef.current(event.documentId);
        } else {
          // No document scope: refresh once and re-issue the active handles.
          void refreshLibraryRef.current().then((list) => {
            if (!list) return;
            const active = list.find((doc) => doc.id === activeIdRef.current);
            if (active) void syncHandlesRef.current(active);
          });
        }
        return;
      }
      const documentId = typeof event.documentId === "string" ? event.documentId : "";
      if (!documentId) return;
      const data = event.data ?? {};
      const state = (typeof data.state === "string" ? data.state : "running") as TaskState;
      const stage = typeof data.stage === "string" ? data.stage : "";
      const progress = typeof data.progress === "number" ? data.progress : undefined;

      if (event.event === "task.progress") {
        setTaskByDoc((current) => ({
          ...current,
          [documentId]: {
            jobId: event.jobId ?? current[documentId]?.jobId ?? null,
            documentId,
            state,
            stage,
            progress,
          },
        }));
        return;
      }
      if (event.event === "task.finished") {
        const published = data.published !== false;
        const warning = typeof data.warning === "string" ? data.warning.trim() : "";
        setTaskByDoc((current) => {
          const next = { ...current };
          delete next[documentId];
          return next;
        });
        if (published) {
          pushToast("success", "翻译完成，已自动加载译文。");
        } else {
          // Publishing failed (e.g. output folder unavailable): the result still
          // lives in the app-data directory and must stay loadable. Never claim
          // it was saved to the configured folder.
          pushToast(
            "info",
            warning || "译文已生成，但保存目录不可用；结果保留在应用数据目录，未写入设置目录。",
          );
        }
        void refreshAfterTaskRef.current(documentId);
        return;
      }
      if (event.event === "task.failed") {
        const error = typeof data.error === "string" ? data.error : "翻译失败";
        setTaskByDoc((current) => ({
          ...current,
          [documentId]: {
            jobId: event.jobId ?? current[documentId]?.jobId ?? null,
            documentId,
            state: "failed",
            stage,
            error,
          },
        }));
        pushToast("error", `翻译失败：${error}`);
        return;
      }
      if (event.event === "task.cancelled") {
        setTaskByDoc((current) => {
          const next = { ...current };
          delete next[documentId];
          return next;
        });
        pushToast("info", "已取消翻译任务。");
      }
    },
    [pushToast],
  );
  const taskHandlerRef = useRef(handleTaskEvent);
  useEffect(() => {
    taskHandlerRef.current = handleTaskEvent;
  }, [handleTaskEvent]);

  useEffect(() => {
    if (bootState !== "ready") return undefined;
    return subscribeTasks((event) => taskHandlerRef.current(event));
  }, [bootState]);

  // Preload-owned drag/drop: File.path no longer exists under contextIsolation.
  useEffect(() => {
    if (bootState !== "ready") return undefined;
    return subscribeDroppedPaths((paths) => {
      setDropActive(false);
      void importPathsRef.current(paths);
    });
  }, [bootState]);

  // ------------------------------------------------------------------ imports
  const importPaths = useCallback(
    async (paths: string[]): Promise<void> => {
      if (paths.length === 0) return;
      if (readOnlyRef.current) {
        pushToast("error", "资料库处于只读保护，无法导入新文献。");
        return;
      }
      setImportBusy(true);
      try {
        const validated = await validateDroppedPaths(paths);
        if (validated.length === 0) {
          pushToast("error", "没有可导入的 PDF 文件（需要绝对路径且文件存在）。");
          return;
        }
        const result = await businessCall("library.import", { paths: validated });
        if (result.skipped.length > 0) {
          pushToast("info", `跳过 ${result.skipped.length} 个文件：${result.skipped[0]?.reason ?? "不可导入"}`);
        }
        const list = await businessCall("library.list", {});
        documentsRef.current = list.documents;
        setDocuments(list.documents);
        const first = result.imported[0];
        if (first) {
          pushToast("success", `已导入 ${result.imported.length} 篇文献。`);
          await openDocumentRef.current(first.id);
        }
      } catch (error) {
        pushToast("error", errorText(error));
      } finally {
        setImportBusy(false);
      }
    },
    [pushToast],
  );
  const importPathsRef = useRef(importPaths);
  useEffect(() => {
    importPathsRef.current = importPaths;
  }, [importPaths]);

  const handlePick = useCallback(async (): Promise<void> => {
    try {
      const paths = await pickPdfPaths();
      if (paths.length > 0) await importPathsRef.current(paths);
    } catch (error) {
      pushToast("error", errorText(error));
    }
  }, [pushToast]);
  const handlePickRef = useRef(handlePick);
  useEffect(() => {
    handlePickRef.current = handlePick;
  }, [handlePick]);

  const handleDropFiles = useCallback(
    async (files: File[]): Promise<void> => {
      setDropActive(false);
      if (files.length === 0) return;
      try {
        const paths = await droppedFilePaths(files);
        await importPathsRef.current(paths);
      } catch (error) {
        pushToast("error", errorText(error));
      }
    },
    [pushToast],
  );

  // ----------------------------------------------------------------- settings
  const saveSettingsPatch = useCallback(
    async (patch: Partial<Settings>): Promise<void> => {
      const snapshot = await businessCall("settings.update", { patch: patch as Record<string, unknown> });
      settingsRef.current = snapshot.settings;
      setSettings(snapshot.settings);
      setHasKey(snapshot.hasKey);
      if (patch.sortOrder) {
        setSort(snapshot.settings.sortOrder === "name" ? "name" : "date");
        await refreshLibraryRef.current();
      }
    },
    [],
  );

  const handleSortChange = useCallback(
    async (next: SortOrder): Promise<void> => {
      setSort(next);
      try {
        await saveSettingsPatch({ sortOrder: next });
      } catch (error) {
        pushToast("error", errorText(error));
      }
    },
    [pushToast, saveSettingsPatch],
  );

  const saveKey = useCallback(
    async (key: string): Promise<boolean> => {
      // The settings dialog flushes pending service/Base URL edits before this
      // call. Read the credential target before and after so the UI can state
      // whether the key landed on a freshly changed target instead of assuming
      // the old one. The host derives the target from its committed settings,
      // so this also verifies the flush really reached the store.
      const before = await businessCall("settings.credentialTarget", {});
      const snapshot = await businessCall("settings.setKey", { key });
      const after = await businessCall("settings.credentialTarget", {});
      const refreshed = await businessCall("settings.get", {});
      settingsRef.current = refreshed.settings;
      setSettings(refreshed.settings);
      setHasKey(refreshed.hasKey);
      pushToast(
        "success",
        before.target === after.target
          ? "API Key 已保存到 Windows 凭据管理器。"
          : "API Key 已按新的服务地址保存。",
      );
      return snapshot.hasKey && refreshed.hasKey;
    },
    [pushToast],
  );


  // -------------------------------------------------------------- translation
  const openTranslate = useCallback(async (doc: DocView): Promise<void> => {
    setTranslateDoc(doc);
    setTranslateAvailability(null);
    try {
      const availability = await businessCall("translation.available", {});
      setTranslateAvailability({ available: availability.available, reason: availability.reason });
    } catch {
      // Method not landed yet: allow the attempt and surface the real error.
      setTranslateAvailability(null);
    }
  }, []);

  const startTranslation = useCallback(
    async (request: TranslateRequest): Promise<void> => {
      const doc = translateDoc;
      if (!doc) return;
      try {
        const result =
          request.scope === "custom"
            ? await businessCall("translation.start", {
                id: doc.id,
                scope: request.scope,
                pages: request.pages,
                force: request.force,
              })
            : await businessCall("translation.start", {
                id: doc.id,
                scope: request.scope,
                force: request.force,
              });
        setTaskByDoc((current) => ({
          ...current,
          [result.documentId]: {
            jobId: result.jobId,
            documentId: result.documentId,
            state: "running",
            stage: "准备",
          },
        }));
        setTranslateDoc(null);
        pushToast("info", "已开始翻译，完成后会自动加载译文。");
      } catch (error) {
        pushToast("error", errorText(error));
      }
    },
    [pushToast, translateDoc],
  );

  const handleCancelTask = useCallback(
    async (jobId: string): Promise<void> => {
      try {
        const cancelled = await cancelTask(jobId);
        if (cancelled) pushToast("info", "正在取消翻译任务…");
      } catch (error) {
        pushToast("error", errorText(error));
      }
    },
    [pushToast],
  );

  // ------------------------------------------------------------- row actions
  const revealDocument = useCallback(
    async (doc: DocView): Promise<void> => {
      try {
        await docReveal(doc.id, "original");
      } catch (error) {
        pushToast("error", errorText(error));
      }
    },
    [pushToast],
  );

  const exportTranslation = useCallback(
    async (doc: DocView): Promise<void> => {
      try {
        const result = await docExportTranslation(doc.id);
        if (result.saved) pushToast("success", "译文已导出。");
      } catch (error) {
        pushToast("error", errorText(error));
      }
    },
    [pushToast],
  );

  const associateTranslation = useCallback(
    async (doc: DocView): Promise<void> => {
      try {
        const paths = await pickPdfPaths();
        if (paths.length === 0) return;
        const updated = await businessCall("library.associateTranslation", { id: doc.id, path: paths[0] });
        const nextDocuments = documentsRef.current.map((item) => (item.id === doc.id ? updated.document : item));
        documentsRef.current = nextDocuments;
        setDocuments(nextDocuments);
        if (activeIdRef.current === doc.id) await syncHandlesRef.current(updated.document);
        pushToast("success", "已关联译文。");
      } catch (error) {
        pushToast("error", errorText(error));
      }
    },
    [pushToast],
  );

  const confirmRemove = useCallback(
    async (deleteFiles: boolean): Promise<void> => {
      const doc = removeDoc;
      if (!doc) return;
      try {
        const task = taskByDocRef.current[doc.documentId];
        if (task?.jobId && ACTIVE_TASK_STATES.includes(task.state as TaskState)) {
          try {
            await cancelTask(task.jobId);
          } catch {
            /* the remove call below will surface a real error if the host refuses */
          }
        }
        const result = await businessCall("library.remove", { id: doc.id, deleteFiles });
        pushToast(
          "success",
          result.filesRecycled ? "已移除记录，文件已移入回收站。" : "已移除记录，文件保留。",
        );
        if (activeIdRef.current === doc.id) {
          activeIdRef.current = null;
          setActiveId(null);
          handlesRef.current = null;
          setHandles(null);
          setActiveSide("left");
        }
        setRemoveDoc(null);
        await refreshLibraryRef.current();
      } catch (error) {
        pushToast("error", errorText(error));
      }
    },
    [pushToast, removeDoc],
  );

  const openRowMenu = useCallback((doc: DocView, x: number, y: number): void => {
    setRowMenu({ doc, x, y });
  }, []);

  const menuItems: MenuItem[] = rowMenu
    ? [
        {
          id: "open",
          label: "打开",
          onSelect: () => void openDocumentRef.current(rowMenu.doc.id),
        },
        {
          id: "reveal",
          label: "打开所在位置",
          onSelect: () => void revealDocument(rowMenu.doc),
        },
        {
          id: "export",
          label: "导出译文…",
          disabled: !rowMenu.doc.translationExists,
          hint: rowMenu.doc.translationExists ? undefined : "该文献还没有译文",
          onSelect: () => void exportTranslation(rowMenu.doc),
        },
        {
          id: "associate",
          label: "关联已有译文…",
          onSelect: () => void associateTranslation(rowMenu.doc),
        },
        {
          id: "remove",
          label: "移除…",
          danger: true,
          separatorBefore: true,
          onSelect: () => setRemoveDoc(rowMenu.doc),
        },
      ]
    : [];

  // ----------------------------------------------------------------- sidelong
  const activeDoc = documents.find((doc) => doc.id === activeId) ?? null;
  const activeTask = activeDoc ? taskByDoc[activeDoc.documentId] ?? null : null;
  const otherTask: SidebarTask | null = (() => {
    for (const [documentId, task] of Object.entries(taskByDoc)) {
      if (!isActiveTask(task)) continue;
      if (activeDoc && documentId === activeDoc.documentId) continue;
      const document = documents.find((doc) => doc.documentId === documentId);
      if (document) return { document, task };
    }
    return null;
  })();

  const pendingTask: PendingTask | null = activeDoc ? taskByDoc[activeDoc.documentId] ?? null : null;
  const readerReady = Boolean(activeDoc && handles && handles.docId === activeDoc.id);
  const opening = Boolean(activeId && !readerReady);

  // -------------------------------------------------------------- ui effects
  useEffect(() => {
    try {
      localStorage.setItem(WIDTH_KEY, String(sidebarWidth));
    } catch {
      /* ignore */
    }
  }, [sidebarWidth]);
  useEffect(() => {
    const onResize = () => setNarrow(window.innerWidth < NARROW_BREAKPOINT);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const onSidebarResizeStart = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = sidebarWidth;
      const onMove = (moveEvent: PointerEvent) => {
        setSidebarWidth(clampSidebarWidth(startWidth + (moveEvent.clientX - startX)));
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [sidebarWidth],
  );

  const handleActiveSideChange = useCallback((side: ReaderSide) => {
    setActiveSide(side);
  }, []);
  const handlePageInfo = useCallback((info: ReaderPageInfo) => {
    setPageInfo((current) => ({ ...current, [info.side]: info }));
  }, []);
  // Reading-state persistence failures must be visible but non-blocking; avoid
  // a toast storm while the host is unavailable.
  const lastStorageErrorAt = useRef(0);
  const handleStorageError = useCallback(
    (message: string) => {
      const now = Date.now();
      if (now - lastStorageErrorAt.current < 5000) return;
      lastStorageErrorAt.current = now;
      pushToast("error", `阅读位置保存失败：${message || "未知错误"}`);
    },
    [pushToast],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.shiftKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "o") {
        event.preventDefault();
        void handlePickRef.current();
      } else if (event.key === ",") {
        event.preventDefault();
        setSettingsOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const readOnlyActive = readOnly?.value ?? false;
  const dropHint = readOnlyActive ? "资料库处于只读保护" : undefined;
  const searchPlaceholder = activeDoc ? `阅读 ${activeDoc.title}` : "未打开论文";

  return (
    <div
      className="app"
      data-testid="app"
      onDragEnter={(event) => {
        event.preventDefault();
        dragDepth.current += 1;
        if (event.dataTransfer?.types.includes("Files")) setDropActive(true);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(event) => {
        event.preventDefault();
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDropActive(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        dragDepth.current = 0;
        setDropActive(false);
        // With the preload-owned hook the drop is resolved there (File.path is
        // not available under contextIsolation); the root handler only clears
        // the visual overlay.
        if (!dropHookAvailable()) {
          void handleDropFiles(Array.from(event.dataTransfer?.files ?? []));
        }
      }}
    >
      {bootState === "ready" ? (
        <>
          <Sidebar
            documents={documents}
            activeId={activeId}
            search={search}
            onSearchChange={setSearch}
            sort={sort}
            onSortChange={(next) => void handleSortChange(next)}
            width={sidebarWidth}
            collapsed={collapsed && readerReady}
            onResizeStart={onSidebarResizeStart}
            onImport={() => void handlePick()}
            importBusy={importBusy}
            onSelectDocument={(doc) => void openDocument(doc.id)}
            onRowContextMenu={openRowMenu}
            onSettings={() => setSettingsOpen(true)}
            otherTask={otherTask}
            onCancelTask={(jobId) => void handleCancelTask(jobId)}
            onOpenTaskDocument={(doc) => void openDocument(doc.id)}
            readOnly={readOnlyActive}
            narrow={narrow}
            booting={false}
          />

          <main className="workspace" aria-label={searchPlaceholder}>
            {readOnlyActive ? (
              <div
                className="readonly-banner"
                data-testid="readonly-banner"
                title={readOnly?.reason || "未提供原因"}
              >
                资料库已进入只读保护（{readOnly?.reason?.trim() || "未提供原因：可能是资料库损坏或版本不受支持"}）。
                可以继续阅读；导入、修改、删除与翻译任务已暂停，原文件不会被覆盖。
              </div>
            ) : null}

            <div className="workspace__content">
              {readerReady && activeDoc && handles ? (
                <ReaderView
                  sidebarCollapsed={collapsed}
                  onToggleSidebar={toggleSidebar}
                  key={activeDoc.id}
                  docId={activeDoc.id}
                  documentId={activeDoc.documentId}
                  title={activeDoc.title}
                  originalToken={handles.originalToken}
                  translationToken={handles.translationToken}
                  activeSide={activeSide}
                  onActiveSideChange={handleActiveSideChange}
                  onPageInfo={handlePageInfo}
                  pendingTask={pendingTask}
                  onStartTranslate={() => void openTranslate(activeDoc)}
                  onStorageError={handleStorageError}
                  onAssociateTranslation={
                    readOnlyActive ? undefined : () => void associateTranslation(activeDoc)
                  }
                />
              ) : opening ? (
                <div className="opening-state" data-testid="opening-state">
                  <div className="opening-state__spinner" aria-hidden="true" />
                  <p>正在打开论文…</p>
                </div>
              ) : (
                <ImportTarget
                  onPick={() => void handlePick()}
                  onDropFiles={(files) => void handleDropFiles(files)}
                  dropActive={dropActive}
                  disabled={readOnlyActive || importBusy}
                  busy={importBusy}
                  hint={dropHint}
                />
              )}
            </div>

            {activeDoc ? (
              <TaskBar
                title={activeDoc.title}
                task={activeTask}
                onCancel={(jobId) => void handleCancelTask(jobId)}
                onRetry={() => void openTranslate(activeDoc)}
              />
            ) : null}
          </main>
        </>
      ) : bootState === "error" ? (
        <div className="boot-state boot-state--error" data-testid="boot-error">
          <h1>无法启动 Paper Reader</h1>
          <p className="boot-state__detail">{bootMessage || "启动时发生未说明的错误。"}</p>
          <p className="boot-state__hint">
            {bootMessage.includes("桥接") || bootMessage.includes("window.paperReader")
              ? "请从 Paper Reader 客户端主程序启动；若在开发环境，请先完成构建并确认 Python host 可以启动。"
              : "可以点下方“重试”；若仍然失败，请保留这条错误信息，便于排查本机服务与资料库状态。"}
          </p>
          <button type="button" className="btn btn--primary btn--md" onClick={() => setBootKey((key) => key + 1)}>
            重试
          </button>
        </div>
      ) : (
        <div className="boot-state" data-testid="boot-loading">
          <div className="boot-state__spinner" aria-hidden="true" />
          <p>正在启动…</p>
        </div>
      )}

      {dropActive ? (
        <div className="drop-overlay" data-testid="drop-overlay" aria-hidden="true">
          <div className="drop-overlay__panel">松开以导入 PDF</div>
        </div>
      ) : null}

      <SettingsDialog
        open={settingsOpen}
        settings={settings}
        hasKey={hasKey}
        readOnly={readOnlyActive}
        onClose={() => setSettingsOpen(false)}
        onPatch={saveSettingsPatch}
        onSaveKey={saveKey}
        onPickDirectory={supportsDirectoryPicker() ? pickDirectory : undefined}
      />

      <TranslateDialog
        open={translateDoc !== null}
        document={translateDoc}
        model={settings?.model ?? ""}
        hasKey={hasKey}
        readOnly={readOnlyActive}
        availability={translateAvailability}
        busy={false}
        onClose={() => setTranslateDoc(null)}
        onOpenSettings={() => {
          setTranslateDoc(null);
          setSettingsOpen(true);
        }}
        onConfirm={startTranslation}
      />

      <RemoveDialog
        open={removeDoc !== null}
        document={removeDoc}
        onClose={() => setRemoveDoc(null)}
        onConfirm={confirmRemove}
      />

      <Menu
        open={rowMenu !== null}
        x={rowMenu?.x ?? 0}
        y={rowMenu?.y ?? 0}
        items={menuItems}
        onClose={() => setRowMenu(null)}
        testId="history-menu"
      />

      <ToastViewport
        toasts={toasts}
        onDismiss={(id) => setToasts((current) => current.filter((toast) => toast.id !== id))}
      />
    </div>
  );
}
