import { useEffect, useRef, type ReactNode } from "react";
import { Icon } from "./Icon";

interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  size?: "narrow" | "normal" | "wide";
  children: ReactNode;
  footer?: ReactNode;
  testId?: string;
  /** When false, Escape and the close button are disabled (for example while saving). */
  dismissable?: boolean;
}

/** A modal built on the native <dialog>: focus trapping and Escape come for free. */
export function Dialog({ open, onClose, title, size = "normal", children, footer, testId, dismissable = true }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  if (!open) return null;
  return (
    <dialog
      ref={ref}
      className={`dialog${size === "narrow" ? " dialog--narrow" : size === "wide" ? " dialog--wide" : ""}`}
      data-testid={testId}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        if (dismissable) onClose();
      }}
      onClick={(event) => {
        // A click on the backdrop lands on the <dialog> element itself.
        if (event.target === ref.current && dismissable) onClose();
      }}
    >
      <header className="dialog__header">
        <h2 className="dialog__title">{title}</h2>
        <button type="button" className="icon-btn" onClick={onClose} disabled={!dismissable} aria-label="Close">
          <Icon name="close" />
        </button>
      </header>
      <div className="dialog__body">{children}</div>
      {footer ? <footer className="dialog__footer">{footer}</footer> : null}
    </dialog>
  );
}
