import type { DocView, SortOrder, TranslationStatus } from "./types";
import { cn, docStatus, formatOpened, formatProgress, statusLabel } from "./format";
import {
  IconChevronLeft,
  IconChevronRight,
  IconMore,
  IconPanelLeft,
  IconPlus,
  IconSearch,
  IconFileText,
  IconSettings,
} from "./icons";
import { Button, Progress } from "./ui";

export interface SidebarTask {
  document: DocView;
  task: TranslationStatus;
}

export interface SidebarProps {
  documents: DocView[];
  activeId: string | null;
  search: string;
  onSearchChange: (value: string) => void;
  sort: SortOrder;
  onSortChange: (sort: SortOrder) => void;
  width: number;
  collapsed: boolean;
  onResizeStart: (event: React.PointerEvent<HTMLDivElement>) => void;
  onImport: () => void;
  importBusy: boolean;
  onSelectDocument: (doc: DocView) => void;
  onRowContextMenu: (doc: DocView, x: number, y: number) => void;
  onSettings: () => void;
  otherTask: SidebarTask | null;
  onCancelTask: (jobId: string) => void;
  onOpenTaskDocument: (doc: DocView) => void;
  readOnly: boolean;
  narrow: boolean;
  booting: boolean;
}

/**
 * Narrow history sidebar: brand, import, search, stable history list, footer
 * with the compact "other document" task strip and the settings entry.
 */
export function Sidebar({
  documents,
  activeId,
  search,
  onSearchChange,
  sort,
  onSortChange,
  width,
  collapsed,
  onResizeStart,
  onImport,
  importBusy,
  onSelectDocument,
  onRowContextMenu,
  onSettings,
  otherTask,
  onCancelTask,
  onOpenTaskDocument,
  readOnly,
  narrow,
  booting,
}: SidebarProps) {
  const filtered = documents.filter((doc) => {
    const needle = search.trim().toLowerCase();
    if (!needle) return true;
    return doc.title.toLowerCase().includes(needle);
  });

  return (
    <aside
      id="paper-reader-sidebar"
      hidden={collapsed}
      className={cn("sidebar", collapsed && "sidebar--collapsed", narrow && "sidebar--narrow")}
      style={{ width }}
      data-testid="sidebar"
      aria-label="文献侧栏"
    >
      <div className="sidebar__top">

        <Button
          variant="primary"
          size={collapsed ? "icon" : "md"}
          icon={<IconPlus size={15} />}
          block={!collapsed}
          className="sidebar__import"
          title="导入 PDF（Ctrl+O）"
          aria-label="导入 PDF"
          data-testid="import-button"
          disabled={importBusy || readOnly}
          onClick={onImport}
        >
          {collapsed ? null : importBusy ? "导入中…" : "导入 PDF"}
        </Button>

        {collapsed ? null : (
          <>
            <div className="sidebar__search">
              <IconSearch size={14} className="sidebar__search-icon" />
              <input
                type="search"
                className="input sidebar__search-input"
                placeholder="搜索历史文献"
                aria-label="搜索历史文献"
                data-testid="history-search"
                value={search}
                onChange={(event) => onSearchChange(event.target.value)}
              />
            </div>
            <div className="sidebar__list-head">
              <span className="sidebar__list-title">{search ? "搜索结果" : "文献列表"}</span>
              <label className="sidebar__sort" title="历史排序">
                <span className="visually-hidden">历史排序</span>
                <select
                  className="select select--mini"
                  value={sort}
                  aria-label="历史排序"
                  data-testid="history-sort"
                  onChange={(event) => onSortChange(event.target.value === "name" ? "name" : "date")}
                >
                  <option value="date">日期</option>
                  <option value="name">名称</option>
                </select>
              </label>
            </div>
          </>
        )}
      </div>

      {collapsed ? null : (
        <div className="sidebar__list" role="list" aria-label="文献列表" data-testid="history-list">
          {booting ? <div className="sidebar__empty">正在读取历史…</div> : null}
          {!booting && filtered.length === 0 ? (
            <div className="sidebar__empty">{search ? "没有匹配的文献" : "暂无文献"}</div>
          ) : null}
          {filtered.map((doc) => {
            const status = docStatus(doc);
            const date = formatOpened(doc.opened);
            const isActive = doc.id === activeId;
            return (
              <div
                key={doc.id}
                role="listitem"
                className={cn("history-row", isActive && "history-row--active", !doc.exists && "history-row--lost")}
                data-testid="history-row"
                data-doc-id={doc.id}
                data-active={isActive ? "true" : "false"}
                data-status={status}
                tabIndex={0}
                title={doc.title}
                aria-current={isActive ? "true" : undefined}
                onClick={() => onSelectDocument(doc)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onSelectDocument(doc);
                  }
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  onRowContextMenu(doc, event.clientX, event.clientY);
                }}
              >
                <div className="history-row__file" aria-hidden="true"><IconFileText size={18} /></div>
                <div className="history-row__body">
                  <div className="history-row__title">{doc.title}</div>
                  <div className="history-row__meta">
                    <span className="history-row__date">{date || "未打开"}</span>
                    <span className={cn("status-chip", `status-chip--${status}`)}>{statusLabel(status)}</span>
                  </div>
                </div>
                <button
                  type="button"
                  className="icon-btn history-row__more"
                  title="更多操作"
                  aria-label={`${doc.title} 的更多操作`}
                  data-testid="history-row-more"
                  onClick={(event) => {
                    event.stopPropagation();
                    onRowContextMenu(doc, event.clientX, event.clientY);
                  }}
                >
                  <IconMore size={14} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      <div className={cn("sidebar__footer", collapsed && "sidebar__footer--collapsed")}>
        {otherTask ? (
          <div className="sidebar-task" data-testid="task-bar" aria-live="polite">
            <div className="sidebar-task__head">
              <button
                type="button"
                className="sidebar-task__title"
                title={`打开 ${otherTask.document.title}`}
                onClick={() => onOpenTaskDocument(otherTask.document)}
              >
                {otherTask.document.title}
              </button>
              <button
                type="button"
                className="sidebar-task__cancel"
                title="取消翻译"
                aria-label="取消翻译"
                data-testid="task-cancel-sidebar"
                onClick={() => {
                  if (otherTask.task.jobId) onCancelTask(otherTask.task.jobId);
                }}
              >
                取消
              </button>
            </div>
            <div className="sidebar-task__stage">{otherTask.task.stage || "翻译中"}</div>
            <Progress value={otherTask.task.progress} label="翻译进度" />
            <div className="sidebar-task__meta">{formatProgress(otherTask.task.progress) ?? "处理中"}</div>
          </div>
        ) : null}

        <button
          type="button"
          className="sidebar__settings"
          title="设置"
          aria-label="设置"
          data-testid="settings-button"
          onClick={onSettings}
        >
          <IconSettings size={16} />
          {collapsed ? null : <span>设置</span>}
        </button>
      </div>

      {collapsed ? null : (
        <div
          className="sidebar__resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整侧栏宽度"
          data-testid="sidebar-resizer"
          onPointerDown={onResizeStart}
        >
          <span className="sidebar__resizer-grip" />
        </div>
      )}

    </aside>
  );
}
