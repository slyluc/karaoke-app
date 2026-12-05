import { Icon } from "./Icon";
import { useApp, useController } from "./context";

/** Short messages at the bottom of the screen. Errors are announced to screen readers. */
export function Toasts({ raised = false }: { raised?: boolean }) {
  const controller = useController();
  const notices = useApp((s) => s.notices);
  if (notices.length === 0) return null;
  return (
    <div className={`toasts${raised ? " toasts--raised" : ""}`} data-testid="toasts">
      {notices.map((notice) => (
        <div
          key={notice.id}
          className={`toast toast--${notice.kind}`}
          role={notice.kind === "error" || notice.kind === "warn" ? "alert" : "status"}
          data-testid="toast"
          data-kind={notice.kind}
          data-key={notice.key}
        >
          <span className="toast__text">{notice.text}</span>
          {notice.actionLabel && notice.action ? (
            <button
              type="button"
              className="btn btn--small"
              onClick={() => {
                notice.action?.();
                controller.dismissNotice(notice.id);
              }}
            >
              {notice.actionLabel}
            </button>
          ) : null}
          <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => controller.dismissNotice(notice.id)}>
            <Icon name="close" />
          </button>
        </div>
      ))}
    </div>
  );
}
