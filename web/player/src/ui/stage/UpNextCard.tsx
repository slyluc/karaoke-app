import { useEffect, useState } from "react";
import { Icon } from "../Icon";
import { useApp, useController } from "../context";

/**
 * Between two songs: who is up, and a few seconds to hand over the microphone before the
 * next song starts by itself.
 */
export function UpNextCard() {
  const controller = useController();
  const upNext = useApp((s) => s.upNext);
  const [secondsLeft, setSecondsLeft] = useState(0);

  useEffect(() => {
    if (!upNext) return;
    const update = () => setSecondsLeft(Math.max(0, Math.ceil((upNext.startsAtMs - Date.now()) / 1000)));
    update();
    const timer = setInterval(update, 200);
    return () => clearInterval(timer);
  }, [upNext]);

  if (!upNext) return null;
  return (
    <div className="upnext" role="status" data-testid="up-next" data-queue-id={upNext.queueId}>
      <div className="upnext__label">Up next</div>
      <div className="upnext__title">{upNext.title}</div>
      <div className="upnext__by">
        {[upNext.artist, upNext.requestedBy ? `${upNext.requestedBy} is up` : null].filter(Boolean).join(" · ")}
      </div>
      <div className="upnext__actions">
        <button type="button" className="btn btn--primary" onClick={() => controller.queue.next()} data-testid="up-next-now">
          <Icon name="play" /> Start now
        </button>
        <button type="button" className="btn btn--quiet" onClick={() => controller.queue.cancelUpNext()} data-testid="up-next-wait">
          Wait
        </button>
        <span className="upnext__count tabular" data-testid="up-next-count">
          starts in {secondsLeft}
        </span>
      </div>
    </div>
  );
}
