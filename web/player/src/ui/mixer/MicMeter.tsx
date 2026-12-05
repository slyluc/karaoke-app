import { useRef } from "react";
import { useController } from "../context";
import { useFrame } from "../hooks";

/** -60 dBFS .. 0 dBFS mapped to 0 .. 1, so quiet singing still moves the bar. */
function meterValue(rms: number): number {
  if (rms <= 0.001) return 0;
  return Math.min(1, Math.max(0, (20 * Math.log10(rms) + 60) / 60));
}

/**
 * A level meter for one phone. It reads the level the host hears straight from the mic
 * feature on every frame and writes one CSS variable; it falls back gently instead of
 * jumping down, which is easier on the eye.
 */
export function MicMeter({ clientId, color, compact = false }: { clientId: string; color?: string; compact?: boolean }) {
  const controller = useController();
  const ref = useRef<HTMLDivElement>(null);
  const shown = useRef(0);

  useFrame(() => {
    const element = ref.current;
    if (!element) return;
    const level = controller.mics.level(clientId);
    const target = meterValue(level.rms);
    shown.current = target > shown.current ? target : Math.max(target, shown.current - 0.02);
    const value = shown.current.toFixed(3);
    if (element.dataset.value !== value) {
      element.dataset.value = value;
      element.style.setProperty("--level", value);
    }
    const clipping = level.peak >= 0.98 ? "true" : "false";
    if (element.dataset.clipping !== clipping) element.dataset.clipping = clipping;
  });

  return (
    <div
      ref={ref}
      className={`meter${compact ? " meter--compact" : ""}`}
      role="img"
      aria-label="Microphone level"
      data-testid={`mic-meter-${clientId}`}
      style={color ? ({ "--meter-color": color } as React.CSSProperties) : undefined}
    >
      <div className="meter__fill" />
    </div>
  );
}
