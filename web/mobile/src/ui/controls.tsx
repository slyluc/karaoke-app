/** Touch-first building blocks: a slider, a switch, and a value that follows the host. */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { clamp, snap } from "../lib/format";

// ----------------------------------------------------------------------------- slider

export interface SliderProps {
  label: string;
  value: number;
  min?: number;
  max: number;
  step?: number;
  disabled?: boolean;
  /** Text read out (and shown by the caller) for the current value. */
  valueText?: string;
  /** Called continuously while the thumb moves. */
  onInput(value: number): void;
  /** Called once when the finger lifts (or a key press ends). */
  onCommit?(value: number): void;
  testId?: string;
}

/** Finger travel, in pixels, before a touch counts as dragging the slider rather than scrolling the page. */
const DRAG_SLOP = 5;
/** Half the thumb width: the value range sits inside the track by this much. */
const THUMB_INSET = 14;

export function Slider({ label, value, min = 0, max, step = 0.01, disabled = false, valueText, onInput, onCommit, testId }: SliderProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const gesture = useRef<{ pointerId: number; startX: number; moved: boolean; last: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const valueAt = useCallback(
    (clientX: number): number => {
      const rect = ref.current?.getBoundingClientRect();
      if (!rect || rect.width <= THUMB_INSET * 2) return value;
      const ratio = clamp((clientX - rect.left - THUMB_INSET) / (rect.width - THUMB_INSET * 2), 0, 1);
      return snap(min + ratio * (max - min), min, max, step);
    },
    [max, min, step, value],
  );

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || (event.pointerType === "mouse" && event.button !== 0)) return;
    gesture.current = { pointerId: event.pointerId, startX: event.clientX, moved: false, last: value };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* capture is a nicety */
    }
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || g.pointerId !== event.pointerId) return;
    if (!g.moved) {
      if (Math.abs(event.clientX - g.startX) < DRAG_SLOP) return;
      g.moved = true;
      setDragging(true);
    }
    const next = valueAt(event.clientX);
    if (next !== g.last) {
      g.last = next;
      onInput(next);
    }
  };

  const finish = (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const g = gesture.current;
    if (!g || g.pointerId !== event.pointerId) return;
    gesture.current = null;
    setDragging(false);
    if (cancelled) {
      // The browser took the gesture over (a vertical scroll). Keep whatever was set so far.
      if (g.moved) onCommit?.(g.last);
      return;
    }
    const next = valueAt(event.clientX); // a plain tap jumps to that spot
    if (next !== g.last) onInput(next);
    onCommit?.(next);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const span = max - min;
    const small = Math.max(step, span / 20);
    let next: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowUp") next = value + small;
    else if (event.key === "ArrowLeft" || event.key === "ArrowDown") next = value - small;
    else if (event.key === "PageUp") next = value + span / 4;
    else if (event.key === "PageDown") next = value - span / 4;
    else if (event.key === "Home") next = min;
    else if (event.key === "End") next = max;
    if (next === null) return;
    event.preventDefault();
    const snapped = snap(next, min, max, step);
    onInput(snapped);
    onCommit?.(snapped);
  };

  const ratio = max > min ? clamp((value - min) / (max - min), 0, 1) : 0;

  return (
    <div
      ref={ref}
      className="slider"
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Number(value.toFixed(3))}
      aria-valuetext={valueText}
      aria-disabled={disabled || undefined}
      data-dragging={dragging || undefined}
      data-testid={testId}
      style={{ "--ratio": ratio } as CSSProperties}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => finish(event, false)}
      onPointerCancel={(event) => finish(event, true)}
      onKeyDown={onKeyDown}
    >
      <div className="slider__track">
        <div className="slider__fill" />
      </div>
      <div className="slider__thumb" />
    </div>
  );
}

// ----------------------------------------------------------------------------- switch

export interface SwitchProps {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange(checked: boolean): void;
  testId?: string;
}

export function Switch({ label, checked, disabled = false, onChange, testId }: SwitchProps) {
  return (
    <button
      type="button"
      className="switch"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      data-testid={testId}
      onClick={() => onChange(!checked)}
    >
      <span className="switch__knob" />
    </button>
  );
}

// ----------------------------------------------------------------------------- following the host

/** How long a locally chosen value is shown before the host's published value takes over again. */
export const LOCAL_HOLD_MS = 900;

/**
 * The host owns the real value. While the singer is changing it (and for a moment after)
 * show what they chose, so the control does not fight the finger; then show the host's.
 */
export function useHostValue<T>(hostValue: T): { value: T; setLocal(value: T): void } {
  const [local, setLocalState] = useState<{ value: T } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const setLocal = useCallback((value: T) => {
    setLocalState({ value });
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setLocalState(null);
    }, LOCAL_HOLD_MS);
  }, []);

  return { value: local ? local.value : hostValue, setLocal };
}

/** Re-render on an interval (for clocks and "has it been too long" checks). */
export function useTick(intervalMs: number, active = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs, active]);
  return now;
}
