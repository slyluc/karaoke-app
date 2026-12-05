import { useRef } from "react";
import { formatTime } from "../../lib/format";
import { useApp, useController } from "../context";
import { useFrame } from "../hooks";

/**
 * Elapsed and total time, always visible on the stage (the control bar steps back while a
 * song plays), plus a hairline across the top of the screen that fills as the song goes.
 */
export function StageClock() {
  const controller = useController();
  const duration = useApp((s) => s.playback.durationSec);
  const elapsedRef = useRef<HTMLSpanElement>(null);
  const lineRef = useRef<HTMLDivElement>(null);

  useFrame(() => {
    const position = controller.engine.isLoaded ? controller.engine.position() : 0;
    const elapsed = elapsedRef.current;
    if (elapsed) {
      const text = formatTime(position);
      if (elapsed.textContent !== text) elapsed.textContent = text;
    }
    lineRef.current?.style.setProperty("--progress", duration > 0 ? Math.min(1, position / duration).toFixed(4) : "0");
  });

  return (
    <>
      <div className="stage__hairline" ref={lineRef} aria-hidden="true" />
      <div className="stage__clock tabular" data-testid="stage-clock">
        <span ref={elapsedRef}>0:00</span>
        <span className="stage__clock-total"> / {formatTime(duration)}</span>
      </div>
    </>
  );
}
