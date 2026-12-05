import { useId, type ReactNode } from "react";
import { useController } from "../context";

interface FaderProps {
  /** Contract path of the value, for example "stems.lead". */
  path: string;
  label: string;
  hint?: ReactNode;
  value: number;
  /** Largest value of the slider (1 for most, 2 for microphone gain). */
  max?: number;
  disabled?: boolean;
  /** CSS colour of the filled part. */
  color?: string;
}

/** One horizontal fader. It writes through the same `mixer.set(path, value)` the phone remotes use. */
export function Fader({ path, label, hint, value, max = 1, disabled = false, color }: FaderProps) {
  const controller = useController();
  const id = useId();
  const percent = Math.round(value * 100);
  return (
    <div className={`fader${disabled ? " fader--disabled" : ""}`}>
      <div className="fader__head">
        <label htmlFor={id} className="fader__label">
          {label}
        </label>
        <span className="fader__value tabular" data-testid={`fader-value-${path}`}>
          {disabled ? "–" : `${percent}%`}
        </span>
      </div>
      <input
        id={id}
        className="slider"
        type="range"
        min={0}
        max={Math.round(max * 100)}
        step={1}
        value={percent}
        disabled={disabled}
        onChange={(event) => controller.mixer.set(path, Number(event.currentTarget.value) / 100)}
        style={{ "--value": `${(value / max) * 100}%`, ...(color ? { "--slider-fill": color } : {}) } as React.CSSProperties}
        data-testid={`fader-${path}`}
        data-path={path}
      />
      {hint ? <div className="fader__hint">{hint}</div> : null}
    </div>
  );
}
