import { createPortal } from "react-dom";
import type { ToastMessage } from "../types";
import { cn } from "../format";
import { IconClose } from "../icons";

export interface ToastViewportProps {
  toasts: ToastMessage[];
  onDismiss: (id: number) => void;
}

/** Bottom-right toast stack; informational only, never blocks the reader. */
export function ToastViewport({ toasts, onDismiss }: ToastViewportProps) {
  if (toasts.length === 0) return null;
  return createPortal(
    <div className="toast-viewport" aria-live="polite" data-testid="toast-viewport">
      {toasts.map((toast) => (
        <div key={toast.id} className={cn("toast", `toast--${toast.tone}`)} role="status">
          <span className="toast__text">{toast.text}</span>
          <button
            type="button"
            className="toast__close"
            aria-label="关闭提示"
            title="关闭"
            onClick={() => onDismiss(toast.id)}
          >
            <IconClose size={12} />
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}
