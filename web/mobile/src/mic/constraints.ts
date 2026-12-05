/**
 * Capture constraints and the values the browser actually applied.
 */
import type { MicConstraints } from "@contracts";

/**
 * Plain values, never `exact`: a phone that cannot switch something off must still give us
 * a microphone. What it really did is read back from `track.getSettings()`.
 */
export const CAPTURE_CONSTRAINTS = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: 1,
} as const;

/** What `track.getSettings()` reported. `null` means the browser did not say. */
export interface ReportedConstraints {
  echoCancellation: boolean | null;
  noiseSuppression: boolean | null;
  autoGainControl: boolean | null;
  channelCount: number | null;
  sampleRate: number | null;
}

export const UNKNOWN_CONSTRAINTS: ReportedConstraints = {
  echoCancellation: null,
  noiseSuppression: null,
  autoGainControl: null,
  channelCount: null,
  sampleRate: null,
};

function bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function readReported(settings: MediaTrackSettings | null | undefined): ReportedConstraints {
  const s = (settings ?? {}) as Record<string, unknown>;
  return {
    echoCancellation: bool(s.echoCancellation),
    noiseSuppression: bool(s.noiseSuppression),
    autoGainControl: bool(s.autoGainControl),
    channelCount: num(s.channelCount),
    sampleRate: num(s.sampleRate),
  };
}

/**
 * The contract's `MicConstraints` needs three booleans, but a browser may leave a value out
 * (Safari reports only echo cancellation). For the wire form an unreported value follows
 * echo cancellation when that is known — on Safari the three are one switch — and is
 * otherwise assumed to be on, which is every browser's default. The screen shows
 * "not reported" for these instead of pretending.
 */
export function toWireConstraints(reported: ReportedConstraints): MicConstraints {
  const fallback = reported.echoCancellation ?? true;
  return {
    echoCancellation: reported.echoCancellation ?? true,
    noiseSuppression: reported.noiseSuppression ?? fallback,
    autoGainControl: reported.autoGainControl ?? fallback,
  };
}

/** Names of the processing steps the phone kept switched on although we asked for off. */
export function processingStillOn(reported: ReportedConstraints): string[] {
  const on: string[] = [];
  if (reported.echoCancellation === true) on.push("echo cancellation");
  if (reported.noiseSuppression === true) on.push("noise suppression");
  if (reported.autoGainControl === true) on.push("automatic volume");
  return on;
}
