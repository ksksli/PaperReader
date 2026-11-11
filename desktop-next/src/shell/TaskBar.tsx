import type { TranslationStatus } from "./types";
import { formatProgress } from "./format";
import { Progress } from "./ui";

export interface TaskBarProps {
  title: string;
  task: TranslationStatus | null;
  onCancel: (jobId: string) => void;
  onRetry: () => void;
}

const ACTIVE_STATES = new Set(["hashing", "running", "cancelling"]);

/**
 * Workspace-bottom bar for the task of the document currently being read.
 * The reader's right pane also shows a wait state; this bar keeps progress and
 * cancel reachable while the user scrolls. Tasks of other documents never
 * appear here (they use the sidebar strip instead).
 */
export function TaskBar({ title, task, onCancel, onRetry }: TaskBarProps) {
  if (!task) return null;
  const failed = task.state === "failed";
  const active = ACTIVE_STATES.has(task.state);
  if (!active && !failed) return null;

  const percent = formatProgress(task.progress);

  return (
    <div className="taskbar" data-testid="task-bar-global" aria-live="polite">
      <div className="taskbar__main">
        <div className="taskbar__head">
          <span className="taskbar__title" title={title}>
            {title}
          </span>
          <span className="taskbar__stage">
            {task.state === "hashing" ? "检查缓存" : task.state === "cancelling" ? "正在取消" : task.stage || "翻译中"}
          </span>
          {percent ? <span className="taskbar__percent">{percent}</span> : null}
        </div>
        {failed ? (
          <div className="taskbar__error">{task.error || "翻译失败"}</div>
        ) : (
          <Progress value={task.progress} label="当前论文翻译进度" testId="task-progress" className="taskbar__progress" />
        )}
      </div>
      {failed ? (
        <button type="button" className="btn btn--default btn--sm" onClick={onRetry} data-testid="task-retry">
          重试
        </button>
      ) : (
        <button
          type="button"
          className="btn btn--quiet btn--sm"
          disabled={task.state === "cancelling"}
          data-testid="task-cancel"
          onClick={() => {
            if (task.jobId) onCancel(task.jobId);
          }}
        >
          {task.state === "cancelling" ? "取消中…" : "取消"}
        </button>
      )}
    </div>
  );
}
