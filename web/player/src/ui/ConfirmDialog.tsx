import { useState, type ReactNode } from "react";
import { Dialog } from "./Dialog";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  /** May be async: the dialog stays open and disabled until it settles. */
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
  testId?: string;
}

/** "Are you sure?" for the things that cannot be undone. */
export function ConfirmDialog({ open, title, children, confirmLabel, onConfirm, onClose, testId }: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
      onClose();
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      size="narrow"
      testId={testId}
      dismissable={!busy}
      footer={
        <>
          <button type="button" className="btn btn--quiet" onClick={onClose} disabled={busy} autoFocus>
            Keep it
          </button>
          <button type="button" className="btn btn--danger" onClick={() => void confirm()} disabled={busy} data-testid="confirm-yes">
            {confirmLabel}
          </button>
        </>
      }
    >
      {children}
    </Dialog>
  );
}
