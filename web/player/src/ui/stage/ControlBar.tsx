import { useRef, type ReactNode } from "react";
import { formatTime } from "../../lib/format";
import { Icon } from "../Icon";
import { useApp, useController } from "../context";
import { useFrame } from "../hooks";

interface ControlBarProps {
  /** Buttons on the left, before the transport (library). */
  leading?: ReactNode;
  /** Buttons on the right, after the time (mixer, phones, full screen). */
  trailing?: ReactNode;
  /** Shown between the transport buttons and the seek bar ("next"). */
  extraTransport?: ReactNode;
}

/** Play / pause, restart, the seek bar and the clock. The clock follows the audio engine directly. */
export function ControlBar({ leading, trailing, extraTransport }: ControlBarProps) {
  const controller = useController();
  const status = useApp((s) => s.playback.status);
  const duration = useApp((s) => s.playback.durationSec);
  const loaded = status === "playing" || status === "paused" || status === "ended";

  const seekRef = useRef<HTMLInputElement>(null);
  const elapsedRef = useRef<HTMLSpanElement>(null);
  const dragging = useRef(false);

  const paint = (position: number) => {
    const elapsed = elapsedRef.current;
    if (elapsed) {
      const text = formatTime(position);
      if (elapsed.textContent !== text) elapsed.textContent = text;
    }
    const seek = seekRef.current;
    if (seek) seek.style.setProperty("--value", `${duration > 0 ? Math.min(100, (position / duration) * 100) : 0}%`);
  };

  useFrame(() => {
    if (dragging.current) return;
    const position = controller.engine.isLoaded ? controller.engine.position() : 0;
    const seek = seekRef.current;
    if (seek && document.activeElement !== seek) seek.value = String(position);
    else if (seek && Math.abs(Number(seek.value) - position) > 0.5) seek.value = String(position);
    paint(position);
  });

  const commit = () => {
    const seek = seekRef.current;
    if (seek) controller.playback.seek(Number(seek.value));
  };

  return (
    <div className="controlbar" data-testid="controlbar">
      <div className="controlbar__group">{leading}</div>

      <div className="controlbar__group">
        <button
          type="button"
          className="icon-btn"
          onClick={() => controller.playback.restart()}
          disabled={!loaded}
          aria-label="Start the song again"
          title="Start again"
          data-testid="restart"
        >
          <Icon name="restart" />
        </button>
        <button
          type="button"
          className="play-btn"
          onClick={() => controller.playback.toggle()}
          disabled={!loaded}
          aria-label={status === "playing" ? "Pause" : "Play"}
          data-testid="play-pause"
          data-status={status}
        >
          <Icon name={status === "playing" ? "pause" : "play"} />
        </button>
        {extraTransport}
      </div>

      <span className="controlbar__time tabular" ref={elapsedRef} data-testid="elapsed">
        0:00
      </span>
      <input
        ref={seekRef}
        className="slider controlbar__seek"
        type="range"
        min={0}
        max={duration || 1}
        step={0.01}
        defaultValue={0}
        disabled={!loaded}
        aria-label="Position in the song"
        data-testid="seek"
        onPointerDown={() => {
          dragging.current = true;
        }}
        onPointerUp={() => {
          if (!dragging.current) return;
          dragging.current = false;
          commit();
        }}
        onPointerCancel={() => {
          dragging.current = false;
        }}
        onChange={(event) => {
          // While the mouse drags, only the picture follows; the jump happens on release.
          paint(Number(event.currentTarget.value));
          if (!dragging.current) commit();
        }}
      />
      <span className="controlbar__time tabular" data-testid="duration">
        {formatTime(duration)}
      </span>

      <div className="controlbar__group">{trailing}</div>
    </div>
  );
}
