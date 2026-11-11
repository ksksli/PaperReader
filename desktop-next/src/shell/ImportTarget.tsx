import { useRef } from "react";
import { cn } from "./format";
import { IconFileText } from "./icons";

export interface ImportTargetProps {
  onPick: () => void;
  dropActive: boolean;
  disabled: boolean;
  busy: boolean;
  hint?: string;
}

/**
 * Empty workspace state: the only call to action before a paper is opened.
 * The whole area is a drop zone; multi-file drops import every PDF.
 */
export function ImportTarget({ onPick, dropActive, disabled, busy, hint }: ImportTargetProps) {
  const counter = useRef(0);

  return (
    <div className="import-target" data-testid="empty-state">
      <div
        className={cn("import-dropzone", dropActive && "import-dropzone--active", disabled && "import-dropzone--disabled")}
        data-testid="import-dropzone"
        onDragEnter={(event) => {
          event.preventDefault();
          counter.current += 1;
        }}
        onDragOver={(event) => {
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={(event) => {
          event.preventDefault();
          counter.current = Math.max(0, counter.current - 1);
        }}
        onDrop={(event) => {
          // Path resolution is owned by the preload; only stop the browser
          // default here.
          event.preventDefault();
          counter.current = 0;
        }}
      >
        <div className="import-dropzone__icon" aria-hidden="true">
          <IconFileText size={28} />
        </div>
        <h1 className="import-dropzone__title">打开一篇论文</h1>
        <p className="import-dropzone__text">拖入 PDF，或从左侧导入</p>
        <span className="import-shortcut"><kbd>Ctrl</kbd><span>+</span><kbd>O</kbd></span>
        {disabled ? <p className="import-dropzone__warn">{hint ?? "当前不可导入"}</p> : null}
      </div>
    </div>
  );
}
