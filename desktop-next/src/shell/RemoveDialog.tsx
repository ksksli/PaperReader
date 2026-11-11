import { useEffect, useState } from "react";
import type { DocView } from "./types";
import { Button, Checkbox, Dialog } from "./ui";

export interface RemoveDialogProps {
  open: boolean;
  document: DocView | null;
  onClose: () => void;
  onConfirm: (deleteFiles: boolean) => Promise<void>;
}

/**
 * Remove a history record. Removing the record alone is the default; recycling
 * the original/translation files requires the explicit checkbox (reset on every
 * open so it never becomes the accidental default).
 */
export function RemoveDialog({ open, document, onClose, onConfirm }: RemoveDialogProps) {
  const [deleteFiles, setDeleteFiles] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setDeleteFiles(false);
      setBusy(false);
    }
  }, [open]);

  if (!document) return null;

  return (
    <Dialog
      open={open}
      title="移除文献"
      onClose={onClose}
      testId="remove-dialog"
      width={440}
      footer={
        <>
          <div className="dialog__spacer" />
          <Button variant="quiet" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button
            variant={deleteFiles ? "danger" : "primary"}
            size="sm"
            disabled={busy}
            data-testid="remove-confirm"
            onClick={() => {
              void (async () => {
                setBusy(true);
                try {
                  await onConfirm(deleteFiles);
                } finally {
                  setBusy(false);
                }
              })();
            }}
          >
            {busy ? "处理中…" : deleteFiles ? "移入回收站并移除" : "仅移除记录"}
          </Button>
        </>
      }
    >
      <p className="dialog__note">
        要从阅读历史中移除
        <strong className="dialog__doc-title" title={document.title}>
          {document.title}
        </strong>
        吗？
      </p>
      <p className="dialog__hint">默认只移除记录，磁盘上的文件不受影响。</p>
      <Checkbox
        label="同时将本地原文与关联译文移入回收站"
        checked={deleteFiles}
        data-testid="remove-delete-files"
        onCheckedChange={setDeleteFiles}
      />
      {deleteFiles ? (
        <p className="dialog__warn dialog__warn--danger">
          文件将移入系统回收站，仍可从回收站还原；与其它记录共享的文件不会被删除。
        </p>
      ) : null}
    </Dialog>
  );
}
