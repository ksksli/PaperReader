import { useId, type ReactNode } from "react";
import { Modal } from "@heroui/react";
import { cn } from "../format";
import { Button } from "./Button";
import { IconClose } from "../icons";

export interface DialogProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
  testId?: string;
  closeTestId?: string;
  className?: string;
  titleId?: string;
}
  
/** Controlled HeroUI modal: the caller owns close approval and draft flushing. */
export function Dialog({ open, title, onClose, children, footer, width = 480,
  testId, closeTestId, className, titleId }: DialogProps) {
  const generatedTitle = useId();
  const headingId = titleId ?? generatedTitle;
  return (
    <Modal.Backdrop isOpen={open} onOpenChange={value => { if (!value) onClose(); }}
      isDismissable className="paper-modal-backdrop">
      <Modal.Container placement="center" className="paper-modal-container">
        <Modal.Dialog className={cn("dialog", className)} style={{ width }} aria-labelledby={headingId} data-testid={testId}>
          <Modal.Header className="dialog__head">
            <Modal.Heading className="dialog__title" id={headingId}>{title}</Modal.Heading>
            <Button variant="quiet" size="icon" aria-label="关闭" title="关闭"
              data-testid={closeTestId} onClick={onClose} icon={<IconClose size={16} />} />
          </Modal.Header>
          <Modal.Body className="dialog__body">{children}</Modal.Body>
          {footer ? <Modal.Footer className="dialog__footer">{footer}</Modal.Footer> : null}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
